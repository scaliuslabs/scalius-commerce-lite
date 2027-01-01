import { Children, Fragment, isValidElement, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { ArrowLeft, MoreHorizontal } from "lucide-react";
import { cn } from "@scalius/shared/utils";
import { Button } from "~/components/ui/button";
import { useMediaQuery } from "~/hooks/use-media-query";
import { useMessages } from "~/i18n";
import { resourceMessages } from "~/i18n/resource";

interface PageHeaderProps {
  /** The page title: wraps, never truncates. */
  title: ReactNode;
  /** Shows a back arrow to this dashboard path (detail and form pages). */
  backTo?: string;
  /** The back arrow's name; "Back" by default. */
  backLabel?: string;
  /** Hides the back arrow where the navigation panel shows (from 984px): settings pages, whose list is in the panel. */
  backOnlyWithoutPanel?: boolean;
  /** Status badges after the title. */
  status?: ReactNode;
  /** One line under the title: "Placed Oct 8 at 3:42 PM · Online store" (P1). */
  meta?: ReactNode;
  /**
   * Who else is on this record (B4's avatars). The space sits on the title
   * line, so people arriving or leaving never move the page; empty renders nothing.
   */
  presence?: ReactNode;
  /**
   * Secondary actions: at most two buttons, then a "More actions" menu for the
   * rest (C4). They come before the primary action.
   */
  actions?: ReactNode;
  /** The page's one primary action, last (C3, C4). */
  primaryAction?: ReactNode;
}

/** Whether the node draws anything: `false`, `null` and fragments of them do not. */
const hasContent = (node: ReactNode): boolean => Children.toArray(node).some((child) =>
  !isValidElement(child) || child.type !== Fragment || hasContent((child.props as { children?: ReactNode }).children));

/**
 * The one page header (Polaris Page): back arrow, title, status and presence
 * on one line, a meta line under it, then secondary actions and the primary
 * action at the end.
 */
export function PageHeader({ title, backTo, backLabel, backOnlyWithoutPanel = false, status, meta, presence, actions, primaryAction }: PageHeaderProps) {
  const t = useMessages(resourceMessages);
  const secondary = hasContent(actions);
  const primary = hasContent(primaryAction);
  const phone = useMediaQuery("(max-width: 639px)");
  // A list's header on a phone: secondary actions that would push the primary one
  // off the title's line fold into "More actions", so the list starts a row higher.
  // A record's stand on a line of their own, and fold when they need a second one.
  const [header, folded] = useFoldedActions(phone && secondary && primary, typeof title === "string" ? title : "", Boolean(backTo));
  return (
    <div ref={header} data-slot="page-header" className="mb-4 flex flex-wrap items-start gap-2">
      {backTo ? (
        // The arrow's middle and the title's first line stand 18px down, on a phone and when a long title wraps.
        <Button variant="ghost" size="icon" asChild className={cn("-my-1 sm:pointer-fine:my-0", backOnlyWithoutPanel && "nav:hidden")}>
          {/* The list above this page, never "the current page" (a link to a parent path counts as active). */}
          <Link to={backTo} activeOptions={{ exact: true }} aria-label={backLabel ?? t("back")}>
            <ArrowLeft className="size-4" />
          </Link>
        </Button>
      ) : null}
      {/* Titles wrap, never truncate (only table cells truncate). A list's actions stay beside its title while they
          fit; a record title keeps at least 192px, so "More actions" drops under it instead of squeezing it to one word a line. */}
      <div data-title-block="" className={cn("flex min-w-0 flex-1 flex-col gap-1", backTo ? "basis-48" : "basis-auto")}>
        {/* On a list the actions stand beside the title, 44px tall to touch: the title is in their middle. */}
        <div className={cn("flex min-h-9 min-w-0 flex-wrap items-center gap-2", !backTo && (secondary || primary) && "max-sm:min-h-11 sm:pointer-coarse:min-h-11")}>
          <h1 data-slot="page-title" className="min-w-0 break-words title-line text-heading-lg">{title}</h1>
          {status}
          {/* Avatars are 28px on a 36px line: arrivals never change the header's height (W1).
              Phones reserve no box: a long title fills the line, and an empty reserved box
              wrapped onto a line of its own, a gap between the title and the actions. */}
          {presence ? <div data-slot="presence" className="flex h-7 items-center empty:hidden max-sm:contents">{presence}</div> : null}
        </div>
        {meta && backTo ? <p className="text-body text-muted-foreground">{meta}</p> : null}
      </div>
      {secondary || primary ? (
        // A record page (it has a back arrow) puts its secondary actions on their own line
        // on phones, so the title and meta line keep the width.
        <div data-slot="page-actions" className={cn("flex flex-wrap items-center gap-2 empty:hidden", backTo && secondary && "max-sm:basis-full")}>
          {folded ? <FoldedActions label={t("moreActions")}>{actions}</FoldedActions> : actions}
          {primaryAction}
        </div>
      ) : null}
      {/* A list's sentence runs under its title and its buttons, so a long one never pushes the main button down. */}
      {meta && !backTo ? <p className="-mt-1 basis-full text-body text-muted-foreground">{meta}</p> : null}
    </div>
  );
}

/**
 * True while folding keeps the actions on the title's line (a record's, on
 * one line of their own): they wrapped, and folded they no longer do. A title too long for even that
 * leaves every action out. Measured again when the header's width or title changes.
 */
function useFoldedActions(enabled: boolean, title: string, ownLine: boolean) {
  const header = useRef<HTMLDivElement>(null);
  const [tried, setTried] = useState<{ at: string; fold: boolean } | null>(null);
  useLayoutEffect(() => {
    const element = header.current;
    if (!enabled || !element) return;
    const measure = () => {
      const block = element.querySelector<HTMLElement>(":scope > [data-title-block]");
      const actions = element.querySelector<HTMLElement>(":scope > [data-slot=page-actions]");
      if (!block || !actions) return;
      const at = `${element.clientWidth} ${title}`;
      const last = actions.lastElementChild as HTMLElement | null;
      const wrapped = ownLine
        ? Boolean(last) && last!.offsetTop > (actions.firstElementChild as HTMLElement).offsetTop
        : actions.offsetTop >= block.offsetTop + block.offsetHeight;
      if (tried && tried.at !== at) setTried(null);
      else if (wrapped && (!tried || tried.fold)) setTried({ at, fold: !tried });
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    for (const node of [element, ...element.children]) observer.observe(node);
    return () => observer.disconnect();
  });
  return [header, enabled && tried?.fold === true] as const;
}

/**
 * Folded actions: a button that shows them under it. They stay mounted while
 * hidden, so a dialog one of them opens outlives the panel, and focus returns
 * to this button when that dialog closes.
 */
function FoldedActions({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  const close = () => {
    trigger.current?.focus();
    setOpen(false);
  };
  return (
    <div
      ref={root}
      className="relative"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !open) return;
        event.preventDefault();
        event.stopPropagation();
        close();
      }}
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
    >
      <Button
        ref={trigger}
        type="button"
        variant="outline"
        size="icon"
        aria-label={label}
        title={label}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((current) => !current)}
      >
        <MoreHorizontal aria-hidden />
      </Button>
      <div
        id={id}
        data-folded-actions=""
        onClick={(event) => {
          if ((event.target as HTMLElement).closest("a, button")) close();
        }}
        className={cn(
          "absolute inset-e-0 top-full z-40 mt-1 w-max min-w-44 flex-col items-stretch gap-2 rounded-xl bg-popover p-2 text-popover-foreground shadow-popover *:justify-start",
          open ? "flex" : "hidden",
        )}
      >
        {children}
      </div>
    </div>
  );
}
