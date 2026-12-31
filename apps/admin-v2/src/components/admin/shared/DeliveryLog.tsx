// Store events sent to a webhook or an app, newest first: what was sent, how it went and when on
// two lines, and the rest in the row once it is opened. It reads whole in a sheet and on a phone.
import { useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { cn } from "@scalius/shared/utils";
import { Badge, type BadgeVariant } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";

export interface DeliveryRow {
  id: string;
  event: string;
  status: { label: string; variant: BadgeVariant };
  /** Under the event: when, the answer, how long it took, the attempts. An absent one is left out. */
  line: ReadonlyArray<string | null>;
  /** What went wrong and what came back. */
  details?: ReactNode;
  /** Ids to look the event up by. */
  facts: ReadonlyArray<readonly [label: string, value: string]>;
  /** Failed for good: it can be sent again. */
  retry: { label: string; loading: boolean; onClick: () => void } | null;
}

export function DeliveryLog({ rows }: { rows: readonly DeliveryRow[] }) {
  const [expanded, setExpanded] = useState<string | null>(null);
  return (
    <ul className="divide-y">
      {rows.map(({ id, event, status, line, details, facts, retry }) => {
        const open = expanded === id;
        const detailsId = `delivery-${id}`;
        return (
          <li key={id} className="text-body">
            <button
              type="button"
              aria-expanded={open}
              aria-controls={open ? detailsId : undefined}
              className="flex min-h-11 w-full items-start gap-1 px-4 py-2 text-start outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              onClick={() => setExpanded(open ? null : id)}
            >
              <span className="flex h-lh items-center">
                <ChevronRight className={cn("size-4 shrink-0 text-muted-foreground rtl:-scale-x-100", open && "rotate-90 rtl:scale-x-100")} aria-hidden="true" />
              </span>
              <span className="min-w-0 flex-1 space-y-0.5">
                <span className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                  <span className="min-w-0 font-medium wrap-anywhere">{event}</span>
                  <Badge variant={status.variant}>{status.label}</Badge>
                </span>
                <span className="flex flex-wrap gap-x-1 text-muted-foreground tabular-nums">
                  {line.filter((part) => part !== null).map((part, index, parts) => <span key={part}>{part}{index < parts.length - 1 ? " ·" : ""}</span>)}
                </span>
              </span>
            </button>
            {open ? (
              <div id={detailsId} className="space-y-3 px-4 pt-1 pb-3 ps-9">
                {details}
                {facts.length > 0 ? (
                  <dl className="space-y-1">
                    {facts.map(([label, value]) => (
                      <div key={label} className="flex flex-wrap gap-x-3">
                        <dt className="text-muted-foreground">{label}</dt>
                        <dd className="break-all font-mono">{value}</dd>
                      </div>
                    ))}
                  </dl>
                ) : null}
                {retry ? <Button type="button" variant="outline" size="sm" loading={retry.loading} onClick={retry.onClick}>{retry.label}</Button> : null}
              </div>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
