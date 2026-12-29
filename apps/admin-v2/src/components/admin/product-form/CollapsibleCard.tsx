import * as React from "react";
import { ChevronDown } from "lucide-react";
import { CardContent, CardFrame } from "../../ui/card";
import { cn } from "@scalius/shared/utils";

const REVEAL_EVENT = "scalius:reveal-card";

/**
 * Opens the collapsible card with this id, scrolls it into view and puts the
 * keyboard on its title (e.g. Inventory's "Add file" opens Digital delivery).
 */
export function revealCard(id: string) {
  window.dispatchEvent(new CustomEvent(REVEAL_EVENT, { detail: id }));
}

interface CollapsibleCardProps {
  title: string;
  /** What the section is for: read while it is open, and while closed when there is no `summary`. */
  description?: string;
  children: React.ReactNode;
  /** The section's state beside its title while it is closed ("2 bundles", "Not set up"): text, not blocks. */
  summary?: React.ReactNode;
  defaultOpen?: boolean;
  /** Anchor for `revealCard(id)` and in-page links. */
  id?: string;
  className?: string;
}

/**
 * An advanced section of an editor: its title is always visible, its body
 * opens from the title row. It starts closed when empty (the caller decides),
 * as one line; inside `CardRows` it is a row of that card. Once opened, the
 * body stays mounted while closed, so an upload or a typed draft inside it
 * survives closing the card.
 */
export function CollapsibleCard({
  title,
  description,
  children,
  summary,
  defaultOpen = false,
  id,
  className,
}: CollapsibleCardProps) {
  const [isOpen, setIsOpen] = React.useState(defaultOpen);
  const [seen, setSeen] = React.useState(defaultOpen);
  const contentId = React.useId();
  const cardRef = React.useRef<HTMLDivElement>(null);
  const toggleRef = React.useRef<HTMLButtonElement>(null);

  React.useEffect(() => {
    if (!id) return;
    const onReveal = (event: Event) => {
      if ((event as CustomEvent<string>).detail !== id) return;
      setIsOpen(true);
      setSeen(true);
      requestAnimationFrame(() => {
        cardRef.current?.scrollIntoView?.({ block: "start", behavior: "smooth" });
        toggleRef.current?.focus({ preventScroll: true });
      });
    };
    window.addEventListener(REVEAL_EVENT, onReveal);
    return () => window.removeEventListener(REVEAL_EVENT, onReveal);
  }, [id]);

  const toggle = () => {
    setIsOpen((open) => !open);
    setSeen(true);
  };
  const note = isOpen ? description : summary ?? description;

  return (
    <CardFrame ref={cardRef} id={id} className={cn("scroll-mt-4", className)}>
      {/* The whole row is the toggle. */}
      <button
        ref={toggleRef}
        type="button"
        className="flex min-h-12 w-full items-center justify-between gap-3 rounded-xl px-4 py-2 text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        aria-expanded={isOpen}
        aria-controls={contentId}
        onClick={toggle}
      >
        <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-3">
          <span className="text-heading-sm">{title}</span>
          {note ? <span className={cn("min-w-0 text-body text-muted-foreground", isOpen && "basis-full")}>{note}</span> : null}
        </span>
        <ChevronDown aria-hidden="true" className={cn("size-4 shrink-0 text-muted-foreground", isOpen && "rotate-180")} />
      </button>
      {seen ? (
        <CardContent id={contentId} hidden={!isOpen} className="space-y-4 pt-2">
          {children}
        </CardContent>
      ) : null}
    </CardFrame>
  );
}
