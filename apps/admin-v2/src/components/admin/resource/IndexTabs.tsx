import { useEffect, useRef } from "react";
import { cn } from "@scalius/shared/utils";
import { useHiddenEdges } from "~/hooks/use-hidden-edges";
import { formatNumber } from "~/i18n";

export interface IndexTab<T extends string> {
  value: T;
  label: string;
  /** A count after the label (Polaris Tabs' `badge`). */
  badge?: number;
}

interface IndexTabsProps<T extends string> {
  tabs: ReadonlyArray<IndexTab<T>>;
  value: T;
  onChange: (value: T) => void;
  label?: string;
}

/**
 * Shopify-style view tabs across the top of a list card (All, Draft, Trash…).
 * When they don't fit (a phone), the edge that has more tabs fades out, and the
 * chosen tab is scrolled into view, so a cut-off tab reads as "scroll", not as broken.
 */
export function IndexTabs<T extends string>({ tabs, value, onChange, label }: IndexTabsProps<T>) {
  const list = useRef<HTMLDivElement>(null);
  const more = useHiddenEdges(list, tabs);

  useEffect(() => {
    list.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [value]);

  return (
    <div className="relative border-b">
      <div ref={list} role="tablist" aria-label={label} onScroll={more.measure} className="scrollbar-none flex gap-1 overflow-x-auto px-2 py-1.5">
        {tabs.map((tab) => {
          const active = tab.value === value;
          return (
            <button
              key={tab.value}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => onChange(tab.value)}
              className={cn(
                "min-h-11 min-w-11 shrink-0 rounded-md px-3 text-body font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:pointer-fine:min-h-8 sm:pointer-fine:min-w-0",
                active ? "bg-muted text-foreground" : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
              )}
            >
              {tab.label}
              {tab.badge !== undefined ? <span className="ms-1.5 tabular-nums text-muted-foreground">{formatNumber(tab.badge)}</span> : null}
            </button>
          );
        })}
      </div>
      {/* Fades sit over the edges and take no clicks; they only exist while there is more that way. */}
      <span
        aria-hidden="true"
        data-fade="before"
        className={cn("pointer-events-none absolute inset-y-0 inset-s-0 w-8 bg-linear-to-r from-card to-transparent rtl:bg-linear-to-l", !more.before && "hidden")}
      />
      <span
        aria-hidden="true"
        data-fade="after"
        className={cn("pointer-events-none absolute inset-y-0 inset-e-0 w-8 bg-linear-to-l from-card to-transparent rtl:bg-linear-to-r", !more.after && "hidden")}
      />
    </div>
  );
}
